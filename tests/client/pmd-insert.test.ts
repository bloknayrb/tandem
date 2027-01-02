import { Editor } from "@tiptap/core";
import type { EditorState, Transaction } from "@tiptap/pm/state";
import { Plugin, type PluginKey, TextSelection } from "@tiptap/pm/state";
import {
  absolutePositionToRelativePosition,
  relativePositionToAbsolutePosition,
  ySyncPluginKey,
} from "@tiptap/y-tiptap";
import { afterEach, describe, expect, it } from "vitest";
import * as Y from "yjs";
import { annotatedIn } from "../../src/client/editor/annotated-in";
import { buildSchemaExtensions } from "../../src/client/editor/editor-extensions";
import { editorCollaboration } from "../../src/client/editor/extensions/collaboration";
import { PmdMarksExtension, pastedSource } from "../../src/client/editor/extensions/pmd-marks";
import { PmdPairsExtension } from "../../src/client/editor/extensions/pmd-pairs";
import {
  EMPTY_VIEW_DATA,
  PmdViewExtension,
  pmdViewKey,
} from "../../src/client/editor/extensions/pmd-view";
import {
  canBox,
  canInsertField,
  fieldTr,
  highlightTr,
  insertBox,
  noHighlightReason,
  pageBreakTr,
} from "../../src/client/editor/pmd-insert";
import { pmdPageEditKey } from "../../src/client/editor/pmd-page-edit/state";
import { startUndoStep } from "../../src/client/editor/properties/properties-commands";
import { filterSlashCommands } from "../../src/client/editor/slash-menu/commands";
import { PMD_COMMANDS } from "../../src/client/editor/slash-menu/pmd-commands";
import { mdastToYDoc, yDocToMdast } from "../../src/server/file-io/mdast-ydoc.js";
import { loadPmd, savePmd } from "../../src/server/file-io/pmd/file.js";
import { Y_MAP_ANNOTATIONS } from "../../src/shared/constants";
import { withBrowser } from "../../src/shared/origins";

/**
 * What the Insert menu puts in, and what goes out with it, through the real
 * reader, the editor's own binding, and the real save.
 */
const getFormat = () => "pmd";
const wrap = (body: string) =>
  `%PMD-0.1\n%PMD:meta\ntitle: t\n%PMD:body\n${body}\n%PMD:style\n%PMD:end\n`;

let editor: Editor;
let ydoc: Y.Doc;
let file: string;

function open(body: string): void {
  file = wrap(body);
  ydoc = new Y.Doc();
  mdastToYDoc(ydoc, loadPmd(file).tree);
  editor = new Editor({
    element: document.body.appendChild(document.createElement("div")),
    extensions: [
      ...buildSchemaExtensions(),
      editorCollaboration(ydoc),
      PmdMarksExtension.configure({ getFormat }),
      PmdPairsExtension.configure({ getFormat }),
      PmdViewExtension.configure({ getFormat }),
    ],
  });
}

afterEach(() => {
  editor?.destroy();
  document.body.innerHTML = "";
});

/** The body as Save would write it. */
const saved = () => {
  const { text } = savePmd(file, yDocToMdast(ydoc));
  return text.slice(text.indexOf("%PMD:body\n") + 10, text.indexOf("\n%PMD:style"));
};

/** Where `words` start in the document. */
function find(words: string): number {
  let at = -1;
  editor.state.doc.descendants((n, pos) => {
    const i = n.isText ? (n.text ?? "").indexOf(words) : -1;
    if (at < 0 && i >= 0) at = pos + i;
    return at < 0;
  });
  if (at < 0) throw new Error(`no "${words}" in the document`);
  return at;
}

function select(from: number, to = from): void {
  editor.view.dispatch(
    editor.state.tr.setSelection(TextSelection.create(editor.state.doc, from, to)),
  );
}

const after = (words: string) => select(find(words) + words.length);
const run = (make: (s: EditorState) => Transaction | null) => {
  const tr = make(editor.state);
  if (!tr) throw new Error("not offered here");
  editor.view.dispatch(tr);
};
const type = (text: string) => editor.view.dispatch(editor.state.tr.insertText(text));
const field = (kind: "field" | "check" | "choice") => run((s) => fieldTr(s, kind));
const box = () => insertBox(editor.view, "note");
/** A box's other line goes in a dispatch of its own, right after the edit. */
const settled = () => Promise.resolve();
/** The words a mark on `words`, set as a comment's place is, is on now. */
function watch(words: string): () => string {
  const at = find(words);
  const flat = (pos: number) => absolutePositionToRelativePosition(pos, type_(), mapping());
  const from = flat(at);
  const to = flat(at + words.length);
  const pos = (rel: unknown) => relativePositionToAbsolutePosition(ydoc, type_(), rel, mapping());
  return () => {
    const [a, b] = [pos(from), pos(to)];
    return a === null || b === null ? "" : editor.state.doc.textBetween(a, b);
  };
}
const type_ = () => ySyncPluginKey.getState(editor.state).type;
const mapping = () => ySyncPluginKey.getState(editor.state).binding.mapping;
/** The textblock that starts with `words`, with its tokens. */
function block(words: string): [number, number] {
  const $at = editor.state.doc.resolve(find(words));
  return [$at.before(), $at.after()];
}
const remove = (from: number, to: number, ui?: string) => {
  const tr = editor.state.tr.delete(from, to);
  editor.view.dispatch(ui ? tr.setMeta("uiEvent", ui) : tr);
};

describe("a page break", () => {
  it.each([
    ["at the end of a paragraph", "One.", "One.\n\n:: page-break\n\nXTwo words.\n\n- a"],
    ["in the middle of one", "Two ", "One.\n\nTwo\n\n:: page-break\n\nXwords.\n\n- a"],
  ])("goes %s, and the caret after it", (_what, words, body) => {
    open("One.\n\nTwo words.\n\n- a");
    after(words);
    run(pageBreakTr);
    type("X");
    expect(saved()).toBe(body);
  });

  it("goes before a line with the caret at its start", () => {
    open("One.\n\nTwo.");
    select(find("Two"));
    run(pageBreakTr);
    expect(saved()).toBe("One.\n\n:: page-break\n\nTwo.");
  });

  it("goes after the whole of what the caret is in, and leaves a line to write on", () => {
    for (const body of [
      "- a\n- b",
      "> quoted",
      "| a | b |\n|:--|:--|\n| c | d |",
      "```\nab\n```",
    ]) {
      open(body);
      after(body.startsWith(">") ? "quo" : "a");
      run(pageBreakTr);
      type("X");
      expect(saved()).toBe(`${body}\n\n:: page-break\n\nX`);
      editor.destroy();
    }
  });

  it("leaves a heading its id", () => {
    open("# Title {#a}\n\nSee [it](#a).");
    after("Title");
    run(pageBreakTr);
    expect(saved()).toBe("# Title {#a}\n\n:: page-break\n\nSee [it](#a).");
  });

  it("never cuts a field in two, but can go between two", () => {
    open("A :field{name=who}:field{name=b} c.");
    after(":field{na");
    run(pageBreakTr);
    expect(saved()).toBe("A :field{name=who}:field{name=b} c.\n\n:: page-break");
    after("A :field{name=who}".slice(2));
    run(pageBreakTr);
    expect(saved()).toMatch(/^A :field\{name=who\}\n\n:: page-break\n\n:field\{name=b\} c\./);
  });

  it("never cuts a table kept as source in two", () => {
    const table = "::: table {#t}\n| a | b |\n|:--|:--|\n| c | d |\n:::";
    open(table);
    after("a | b");
    run(pageBreakTr);
    expect(saved()).toBe(`${table}\n\n:: page-break`);
  });
});

describe("a box", () => {
  it("goes around the line the caret is in, in one undo step", () => {
    open("One.\n\nTwo.\n\nThree.");
    after("Two");
    startUndoStep(editor);
    box();
    expect(saved()).toBe("One.\n\n::: note\n\nTwo.\n\n:::\n\nThree.");
    editor.commands.undo();
    expect(saved()).toBe("One.\n\nTwo.\n\nThree.");
  });

  it("goes around every block of a selection, and the last line stays one to write on", () => {
    open("One.\n\n- a\n- b\n\nTwo.");
    select(find("b"), find("Two") + 1);
    box();
    select(editor.state.doc.content.size - 1);
    type("X");
    expect(saved()).toBe("One.\n\n::: note\n\n- a\n- b\n\nTwo.\n\n:::\n\nX");
  });

  it("leaves every comment in its place, when it is the only block too", () => {
    for (const body of ["Two words.", "Two words.\n\nMore."]) {
      open(body);
      const words = watch("words");
      after("Two");
      box();
      expect(saved()).toContain("::: note\n\nTwo words.\n\n:::");
      expect(words()).toBe("words");
      editor.destroy();
    }
  });

  it("leaves out a block the selection only comes to the start of", () => {
    open("One\n\nTwo\n\nThree\n\n- item");
    select(find("One"), find("Three"));
    box();
    expect(saved()).toBe("::: note\n\nOne\n\nTwo\n\n:::\n\nThree\n\n- item");
    select(find("Three"), find("item"));
    box();
    expect(saved()).toBe("::: note\n\nOne\n\nTwo\n\n:::\n\n::: note\n\nThree\n\n:::\n\n- item");
  });

  it("is not offered around half of another box", () => {
    open("::: note\nIn.\n:::\n\nOut.");
    select(find("In"), find("Out"));
    expect(canBox(editor.state)).toBe(false);
    after("In");
    expect(canBox(editor.state)).toBe(true);
  });
});

describe("a field", () => {
  it("has a name of its own, wherever the others are", () => {
    open(
      "A :field{name=field-1} :mark[:field{name=field-2}]\n\n" +
        "::: table\n| a |\n|:--|\n| :field{name=field-3} |\n:::\n\nEnd",
    );
    editor.view.dispatch(
      editor.state.tr.setMeta(pmdViewKey, {
        data: { ...EMPTY_VIEW_DATA, form: { "field-4": "x" }, kept: ["field-5"] },
      }),
    );
    after("End");
    field("field");
    expect(saved()).toMatch(/End :field\{name=field-6\}$/);
  });

  it("goes in a heading, before its id", () => {
    open("# Title {#a}\n\nEnd.");
    after("Title");
    field("field");
    expect(saved()).toBe("# Title :field{name=field-1} {#a}\n\nEnd.");
  });

  it("goes in a table's cell and in a list", () => {
    open("| a | b |\n|:--|:--|\n| c | d |\n\n- item");
    after("d");
    field("check");
    after("item");
    field("field");
    expect(saved()).toBe(
      "| a | b |\n|:--|:--|\n| c | d :check{name=check-1} |\n\n- item :field{name=field-1}",
    );
  });

  it("is not offered in source, in code, or inside another one", () => {
    open("::: note\nIn.\n:::\n\n```\ncode\n```\n\nA :field{name=who}.");
    for (const words of [": not", "cod", ":field{na"]) {
      after(words);
      expect(canInsertField(editor.state), words).toBe(false);
    }
  });

  it("of a choice is two options first, and one more of the same group after that", () => {
    open("Lunch:\n\nNext.");
    after("Lunch:");
    field("choice");
    field("choice");
    after("Nex");
    field("choice");
    expect(saved()).toBe(
      "Lunch: :choice{name=choice-1 value=option-1} Option 1 " +
        ":choice{name=choice-1 value=option-2} Option 2 " +
        ":choice{name=choice-1 value=option-3} Option 3\n\n" +
        "Nex :choice{name=choice-1 value=option-4} Option 4t.",
    );
  });
});

describe("a name that needs quotes", () => {
  it("keeps them in the option that joins its group", () => {
    open(':choice{name="full name" value=x} X');
    after(" X");
    field("choice");
    expect(saved()).toBe(
      ':choice{name="full name" value=x} X :choice{name="full name" value=option-2} Option 2',
    );
  });
});

describe("while the pages are edited", () => {
  it("every row says so, and no other reason", () => {
    open("Some text");
    select(find("Some"), find("Some") + 4);
    const on = new Plugin({
      key: pmdPageEditKey as PluginKey,
      state: { init: () => ({}), apply: (_, v) => v },
    });
    const state = editor.state.reconfigure({ plugins: [...editor.state.plugins, on] });
    const reasons = [
      ...PMD_COMMANDS.map((c) => c.whyNot?.(state)),
      noHighlightReason(state, () => false),
    ];
    expect(new Set(reasons)).toEqual(new Set(["Not while you edit on the pages"]));
  });
});

describe("a comment on the words", () => {
  it("is found by its place, and a broken record stops nothing", () => {
    open("One two three");
    const map = ydoc.getMap(Y_MAP_ANNOTATIONS);
    const put = (key: string, value: unknown) => withBrowser(ydoc, () => map.set(key, value));
    const on = (words: string) => {
      const at = find(words);
      return annotatedIn(ydoc, editor.state.doc, at, at + words.length);
    };
    put("broken", { status: "pending", type: "flag", range: null, relRange: { fromRel: 3 } });
    expect(on("two")).toBe(false);
    put("a", { type: "comment", author: "user", status: "pending", range: { from: 4, to: 7 } });
    expect(["One", "two", "three"].map(on)).toEqual([false, true, false]);
    put("a", { type: "comment", author: "user", status: "accepted", range: { from: 4, to: 7 } });
    expect(on("two")).toBe(false);
  });
});

describe("a choice before another construct", () => {
  it.each([":field{name=who} is", ":mark[x] z"])("leaves %s as it was", (rest) => {
    open(rest);
    select(1);
    field("choice");
    expect(saved()).toMatch(new RegExp(` Option 2 ${rest.replace(/[[\]{}]/g, "\\$&")}$`));
  });
});

describe("a page highlight", () => {
  const none = () => false;

  it("keeps the words as they are", () => {
    open("Some [odd] *text: a\\*b here.");
    select(find("[odd]"), find(" here"));
    expect(noHighlightReason(editor.state, none)).toBeNull();
    run((state) => highlightTr(state, none));
    expect(saved()).toBe("Some :mark[\\[odd\\] \\*text: a\\*b] here.");
    type("!");
    expect(saved()).toBe("Some :mark[\\[odd\\] \\*text: a\\*b]! here.");
  });

  it("says why it can't be used", () => {
    open("One **bold** two.\n\nThree {x}");
    const why = (from: number, to = from, annotated = none) => {
      select(from, to);
      return noHighlightReason(editor.state, annotated);
    };
    expect(why(2)).toMatch(/Select some text/);
    expect(why(find("One"), find("Three") + 2)).toMatch(/one paragraph/);
    expect(why(find("One"), find("two"))).toMatch(/no formatting/);
    expect(why(find("wo."), find("wo.") + 2)).toMatch(/whole words/);
    expect(why(find("two"), find("two") + 3)).toBeNull();
    expect(why(find("two"), find("two") + 3, () => true)).toMatch(/comment/);
    editor.destroy();
    open("Call the list\n\\- one thing\n\nTwo\nlines.");
    expect(why(find("Call"), find("Call") + 20)).toMatch(/one line/);
    expect(why(find("Two"), find("Two") + 9)).toBeNull();
  });
});

describe("a box goes out as a pair", () => {
  const BOX = "One.\n\n::: note\nIn.\n:::\n\nLast.";

  it("when either of its lines is deleted, and comes back with one undo", async () => {
    for (const line of ["::: note", ":::"]) {
      open(BOX);
      startUndoStep(editor);
      const [from, to] = line === ":::" ? [block("In.")[1], block("Last.")[0]] : block(line);
      remove(from, to);
      await settled();
      expect(saved(), line).toBe("One.\n\nIn.\n\nLast.");
      editor.commands.undo();
      expect(saved(), line).toBe(BOX);
      editor.commands.redo();
      expect(saved(), line).toBe("One.\n\nIn.\n\nLast.");
      editor.destroy();
    }
  });

  it("when the line is emptied, which is then a line to write on", async () => {
    open(BOX);
    const at = find("::: note");
    remove(at, at + "::: note".length);
    await settled();
    select(at);
    type("a <b>x</b>");
    expect(saved()).toBe("One.\n\na \\<b>x\\</b>\n\nIn.\n\nLast.");
  });

  it("with the inner one alone of two", async () => {
    open("::: outer\n::: inner\nIn.\n:::\nMore.\n:::");
    remove(...block("::: inner"));
    await settled();
    expect(editor.state.doc.children.map((n) => n.textContent)).toEqual([
      "::: outer",
      "In.",
      "More.",
      ":::",
    ]);
  });

  it("but two boxes joined by a deletion are one", async () => {
    open("::: a\nOne.\n:::\n\n::: b\nTwo.\n:::");
    remove(block("One.")[1], block("Two.")[0]);
    await settled();
    expect(saved()).toBe("::: a\nOne.\n\nTwo.\n:::");
  });

  it("not on a cut, an edit of its text, or Enter before it", async () => {
    for (const edit of [
      () => remove(...block("::: note"), "cut"),
      () => remove(find("note"), find("note") + 2),
      () => {
        select(find("::: note"));
        editor.commands.splitBlock();
      },
    ]) {
      open(BOX);
      const closers = () => editor.state.doc.children.filter((n) => n.textContent === ":::").length;
      edit();
      await settled();
      expect(closers()).toBe(1);
      editor.destroy();
    }
  });

  it("not where a marker had no partner before: the one left may be another box's", async () => {
    open(BOX);
    editor.view.dispatch(
      editor.state.tr.insert(
        block("One.")[0],
        editor.schema.nodes.paragraph.create({ markdownHtml: true }, editor.schema.text("::: x")),
      ),
    );
    remove(...block("::: note"));
    await settled();
    expect(editor.state.doc.children.map((n) => n.textContent)).toContain(":::");
  });

  it("not on someone else's change", async () => {
    open(BOX);
    const other = new Y.Doc();
    Y.applyUpdate(other, Y.encodeStateAsUpdate(ydoc));
    other.getXmlFragment("default").delete(1, 1);
    Y.applyUpdate(ydoc, Y.encodeStateAsUpdate(other));
    await settled();
    expect(editor.state.doc.children.map((n) => n.textContent)).toEqual([
      "One.",
      "In.",
      ":::",
      "Last.",
    ]);
  });

  it("with every comment on what was in it, when the box is all there is", async () => {
    for (const line of ["::: note", ":::"]) {
      open("> ::: note\n> Two words.\n> :::");
      const words = watch("words");
      remove(...block(line));
      await settled();
      expect(editor.state.doc.textContent, line).toBe("Two words.");
      expect(words(), line).toBe("words");
      editor.destroy();
    }
  });

  it("when its line is deleted letter by letter: what is typed there is text", async () => {
    open(BOX);
    const at = find("::: note");
    for (let n = "::: note".length; n > 0; n--) remove(at + n - 1, at + n);
    await settled();
    select(at);
    type("*a* <b>");
    expect(saved()).toContain("\\*a\\* \\<b>");
  });

  it("whichever of several lines that read the same it is", async () => {
    const left = () => editor.state.doc.children.map((n) => n.textContent);
    open("::: a\n::: b\n::: c\nIn.\n:::\n:::\n:::");
    remove(block("In.")[1], block("In.")[1] + 5);
    await settled();
    expect(left()).toEqual(["::: a", "::: b", "In.", ":::", ":::"]);
    editor.destroy();

    open("::: note\n::: figure\nCap.\n:::\nMore.\n:::");
    remove(find("Cap.") + 4, find("More.") + 5);
    await settled();
    expect(left()).toEqual(["::: note", "Cap.", ":::"]);
    editor.destroy();

    open("::: note\nOne.\n\n::: note\nTwo.\n:::\n:::");
    remove(block("::: note")[0], block("One.")[1]);
    await settled();
    expect(left()).toEqual(["::: note", "Two.", ":::"]);
  });
});

describe("a pasted copy", () => {
  const paste = (from: number, to: number, at: number, meta: [string, unknown] = ["paste", true]) =>
    editor.view.dispatch(
      editor.state.tr
        .insert(at, editor.state.doc.slice(from, to).content)
        .setMeta(meta[0], meta[1]),
    );

  it("has field names and ids of its own, and the first ones stay", () => {
    open(
      "# Head {#a}\n\n::: note {#b}\nA :field{name=who} :check{name=ok}\n:::\n\n" +
        ":choice{name=c value=x} X :choice{name=c value=y} Y\n\nSee [it](#a).",
    );
    const end = editor.state.doc.content.size;
    paste(0, end, end);
    expect(saved()).toBe(
      "# Head {#a}\n\n::: note {#b}\nA :field{name=who} :check{name=ok}\n:::\n\n" +
        ":choice{name=c value=x} X :choice{name=c value=y} Y\n\nSee [it](#a).\n\n" +
        "# Head {#a-2}\n\n::: note {#b-2}\n\nA :field{name=who-2} :check{name=ok-2}\n\n:::\n\n" +
        ":choice{name=c-2 value=x} X :choice{name=c-2 value=y} Y\n\nSee [it](#a).",
    );
  });

  it("never takes a name that has an answer", () => {
    open("A :field{name=who} b");
    editor.view.dispatch(
      editor.state.tr.setMeta(pmdViewKey, {
        data: { ...EMPTY_VIEW_DATA, form: { "who-2": "x" }, kept: ["who-3"] },
      }),
    );
    const end = editor.state.doc.content.size;
    paste(0, end, end);
    expect(saved()).toBe("A :field{name=who} b\n\nA :field{name=who-4} b");
  });

  it("keeps the quotes of a name that needs them", () => {
    open('A :field{name="full name"} b');
    const end = editor.state.doc.content.size;
    paste(0, end, end);
    expect(saved()).toBe('A :field{name="full name"} b\n\nA :field{name="full name-2"} b');
  });

  it("keeps its names when the first one was cut", () => {
    open("A :field{name=who}\n\nB");
    const [from, to] = block("A ");
    const cut = editor.state.doc.slice(from, to).content;
    remove(from, to, "cut");
    for (let i = 0; i < 2; i++) {
      editor.view.dispatch(
        editor.state.tr.insert(editor.state.doc.content.size, cut).setMeta("paste", true),
      );
    }
    expect(saved()).toBe("B\n\nA :field{name=who}\n\nA :field{name=who-2}");
  });

  it("into a table kept as source too", () => {
    const table = "::: table\n| a |\n|:--|\n| b |\n:::";
    open(`:field{name=who}\n\n${table}`);
    const at = find("b |");
    editor.view.dispatch(
      editor.state.tr.insertText(":field{name=who} ", at).setMeta(pastedSource, true),
    );
    expect(saved()).toContain("| :field{name=who-2} b |");
  });

  it("has row ids of its own, as a table and as a row", () => {
    const row = "| b | {#r1}";
    open(`::: table {#t}\n| a |\n|:--|\n${row}\n:::`);
    const end = editor.state.doc.content.size;
    paste(0, end, end);
    expect(saved()).toContain("::: table {#t-2}\n| a |\n|:--|\n| b | {#r1-2}\n:::");
    const at = find(row) + row.length;
    editor.view.dispatch(editor.state.tr.insertText(`\n${row}`, at).setMeta(pastedSource, true));
    expect(saved()).toContain("| b | {#r1}\n| b | {#r1-3}\n:::");
  });

  it("gets no name that another thing in it keeps", () => {
    open(":field{name=who} x\n\n:field{name=who} :choice{name=who-2 value=a} A");
    const [from, to] = [...Array(1)].map(() => [
      editor.state.doc.child(0).nodeSize,
      editor.state.doc.content.size,
    ])[0];
    const second = editor.state.doc.slice(from, to).content;
    editor.view.dispatch(editor.state.tr.delete(from, to).setMeta("uiEvent", "cut"));
    editor.view.dispatch(
      editor.state.tr.insert(editor.state.doc.content.size, second).setMeta("paste", true),
    );
    expect(saved()).toContain(":field{name=who-3} :choice{name=who-2 value=a}");
  });
});

it("the slash menu offers them in a .pmd alone, and `/box` is the box", () => {
  open("One.");
  const ids = (q: string, format: string) =>
    filterSlashCommands(q, format, editor.state).map((c) => c.id);
  expect(ids("", "md").some((id) => id.startsWith("pmd-"))).toBe(false);
  expect(ids("box", "pmd")[0]).toBe("pmd-box");
  expect(ids("", "pmd").filter((id) => id.startsWith("pmd-"))).toHaveLength(6);
});
