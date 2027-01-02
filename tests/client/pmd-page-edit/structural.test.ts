/**
 * Which edits lay out soon (lists-and-quotes plan L2b, item 4, C7, R2-2, R3-2):
 * one test per key that changes the leaves, and the edits that must keep the
 * typing pause (typing in a leaf, anything outside lists and quotes).
 */
import { Editor } from "@tiptap/core";
import { DOMParser, Fragment, Slice } from "@tiptap/pm/model";
import { TextSelection, type Transaction } from "@tiptap/pm/state";
import { ReplaceStep } from "@tiptap/pm/transform";
import { afterEach, describe, expect, it } from "vitest";
import { buildSchemaExtensions } from "../../../src/client/editor/editor-extensions";
import { isStructural, syncStructural } from "../../../src/client/editor/pmd-page-edit/structural";

const editors: Editor[] = [];
afterEach(() => {
  for (const e of editors.splice(0)) e.destroy();
});

/** An editor on `html`, the caret at the first occurrence of `at` (+ `off`). */
function setup(html: string, at: string, off = 0) {
  const element = document.createElement("div");
  document.body.appendChild(element);
  const e = new Editor({ element, content: html, extensions: buildSchemaExtensions() });
  editors.push(e);
  let pos = -1;
  e.state.doc.descendants((n, p) => {
    if (pos < 0 && n.isText && n.text?.includes(at)) pos = p + n.text.indexOf(at) + off;
  });
  if (pos < 0) throw new Error(`no ${at}`);
  e.view.dispatch(e.state.tr.setSelection(TextSelection.create(e.state.doc, pos))); // selection-ok: test
  const trs: Transaction[] = [];
  e.on("transaction", ({ transaction }) => {
    if (transaction.docChanged) trs.push(transaction);
  });
  return { e, trs };
}

/** Whether the edit's transactions changed the doc and any one counts as structural. */
function judged(trs: Transaction[]): boolean {
  expect(trs.length).toBeGreaterThan(0);
  return trs.some(isStructural);
}

const LIST = "<ul><li><p>one</p></li><li><p>two</p></li></ul>";

describe("a structural edit", () => {
  it("is deleting a whole item, as Shift+Down then Delete does", () => {
    const { e, trs } = setup(
      "<ol><li><p>one</p></li><li><p>two</p></li><li><p>three</p></li></ol>",
      "two",
    );
    const $p = e.state.selection.$from;
    // The item holding "two", from its start to its end: a step between blocks.
    const from = $p.before($p.depth - 1);
    const to = $p.after($p.depth - 1);
    e.view.dispatch(e.state.tr.delete(from, to));
    expect(e.state.doc.textContent).toBe("onethree");
    expect(judged(trs)).toBe(true);
  });

  it("is deleting a whole list between two paragraphs", () => {
    // PR 3027 review 3, finding 4: every step end sits in a top-level paragraph.
    const { e, trs } = setup(`<p>above here</p>${LIST}<p>below here</p>`, "above", 3);
    let to = -1;
    e.state.doc.descendants((n, p) => {
      if (to < 0 && n.isText && n.text === "below here") to = p + 3;
    });
    e.view.dispatch(e.state.tr.delete(e.state.selection.from, to));
    expect(e.state.doc.childCount).toBe(1);
    expect(judged(trs)).toBe(true);
  });

  it("is Enter at an item's end", () => {
    const { e, trs } = setup(LIST, "one", 3);
    expect(e.commands.splitListItem("listItem")).toBe(true);
    expect(judged(trs)).toBe(true);
  });

  it("is Enter on an empty item (it leaves the list)", () => {
    const { e, trs } = setup("<ul><li><p>one</p></li><li><p>x</p></li></ul>", "x");
    e.commands.deleteRange({ from: e.state.selection.from, to: e.state.selection.from + 1 });
    trs.length = 0;
    expect(e.commands.liftListItem("listItem")).toBe(true);
    expect(judged(trs)).toBe(true);
  });

  it("is Tab and Shift+Tab", () => {
    const { e, trs } = setup(LIST, "two");
    expect(e.commands.sinkListItem("listItem")).toBe(true);
    expect(judged(trs)).toBe(true);
    trs.length = 0;
    expect(e.commands.liftListItem("listItem")).toBe(true);
    expect(judged(trs)).toBe(true);
  });

  it("is Backspace at an item's start and Delete at its end (joins)", () => {
    const back = setup(LIST, "two");
    expect(back.e.commands.joinBackward()).toBe(true);
    expect(judged(back.trs)).toBe(true);
    const del = setup(LIST, "one", 3);
    expect(del.e.commands.joinForward()).toBe(true);
    expect(judged(del.trs)).toBe(true);
  });

  it("is a paste of several paragraphs into an item", () => {
    const { e, trs } = setup(LIST, "one", 3);
    e.commands.insertContent("<p>a</p><p>b</p>");
    expect(judged(trs)).toBe(true);
  });

  it("is a paste of a list into a top-level paragraph", () => {
    // PR 3027 review 7, finding 2: no step end sits in a container.
    for (const at of ["", "alpha"]) {
      const { e, trs } = setup(
        at ? "<p>alpha beta</p><p>gamma</p>" : "<p>x</p><p>gamma</p>",
        at || "x",
        at ? 5 : 1,
      );
      e.commands.insertContent("<ul><li><p>a</p></li><li><p>b</p></li></ul>");
      expect(e.state.doc.textContent).toContain("ab");
      expect(judged(trs), at || "end").toBe(true);
    }
  });

  it("is Mod-Shift-8, Mod-Shift-7 and Mod-Shift-B on a paragraph", () => {
    for (const cmd of ["toggleBulletList", "toggleOrderedList", "toggleBlockquote"] as const) {
      const { e, trs } = setup("<p>alpha</p><p>beta</p>", "beta");
      expect(e.commands[cmd]()).toBe(true);
      expect(judged(trs), cmd).toBe(true);
    }
  });

  it("is Enter and a tick in a checkbox list", () => {
    const html =
      '<ul><li data-checked="false"><p>one</p></li><li data-checked="false"><p>two</p></li></ul>';
    const { e, trs } = setup(html, "one", 3);
    expect(e.commands.splitListItem("listItem")).toBe(true);
    expect(judged(trs)).toBe(true);
    trs.length = 0;
    let item = -1;
    e.state.doc.descendants((n, p) => {
      if (item < 0 && n.type.name === "listItem") item = p;
    });
    e.view.dispatch(e.state.tr.setNodeAttribute(item, "checked", true));
    expect(judged(trs)).toBe(true);
  });

  it("is typing in a quote's new paragraph (Enter in a quote)", () => {
    const { e, trs } = setup("<blockquote><p>said</p></blockquote>", "said", 4);
    expect(e.commands.splitBlock()).toBe(true);
    expect(judged(trs)).toBe(true);
  });
});

describe("not a structural edit", () => {
  it("is typing or deleting inside one item", () => {
    const { e, trs } = setup(LIST, "one", 1);
    e.commands.insertContent("x");
    e.commands.deleteRange({ from: e.state.selection.from - 1, to: e.state.selection.from });
    expect(judged(trs)).toBe(false);
  });

  it("is Enter, a join or a paste outside lists and quotes", () => {
    const { e, trs } = setup(`<p>one</p><p>two</p>${LIST}`, "one", 3);
    expect(e.commands.splitBlock()).toBe(true);
    e.commands.insertContent("<p>a</p><p>b</p>");
    expect(judged(trs)).toBe(false);
    trs.length = 0;
    const j = setup("<p>one</p><p>two</p>", "two");
    expect(j.e.commands.joinBackward()).toBe(true);
    expect(judged(j.trs)).toBe(false);
  });

  it("is not an open slice of inline content landing in one item's text (PR 3027 review 18, finding 2)", () => {
    const { e } = setup(LIST, "one");
    const { schema } = e;
    const para = (t: string) => schema.node("paragraph", null, [schema.text(t)]);
    const at = e.state.selection.head;
    const word = new Slice(Fragment.from(para("word")), 1, 1);
    expect(isStructural(e.state.tr.step(new ReplaceStep(at, at + 1, word)))).toBe(false);
    // Two paragraphs' worth is structural: it adds a leaf.
    const two = new Slice(Fragment.from([para("a"), para("b")]), 1, 1);
    expect(isStructural(e.state.tr.step(new ReplaceStep(at, at + 1, two)))).toBe(true);
  });

  it("is a transaction that changes nothing", () => {
    const { e } = setup(LIST, "one");
    expect(isStructural(e.state.tr)).toBe(false);
  });
});

describe("a y-sync change, judged by its leaves (PR 3027 review 1, finding 3)", () => {
  const docOf = (html: string) => setup(html, html.includes("one") ? "one" : "a").e.state.doc;
  it("is structural when an undo takes an item out of a list", () => {
    const three = "<ul><li><p>one</p></li><li><p>two</p></li><li><p>three</p></li></ul>";
    expect(syncStructural(docOf(three), docOf(LIST))).toBe(true);
  });
  it("is structural when an undo lifts an item out of a quote", () => {
    expect(
      syncStructural(
        docOf("<blockquote><p>one</p></blockquote><p>two</p>"),
        docOf("<p>one</p><p>two</p>"),
      ),
    ).toBe(true);
  });
  it("is structural when an undo unticks a task or moves a list's start (PR 3027 review 14, finding 1)", () => {
    const task = (on: boolean) =>
      `<ul data-type="taskList"><li data-type="taskItem" data-checked="${on}"><p>one</p></li></ul>`;
    expect(syncStructural(docOf(task(true)), docOf(task(false)))).toBe(true);
    expect(syncStructural(docOf(task(true)), docOf(task(true)))).toBe(false);
    expect(
      syncStructural(
        docOf('<ol start="3"><li><p>one</p></li></ol>'),
        docOf("<ol><li><p>one</p></li></ol>"),
      ),
    ).toBe(true);
  });
  it("walks only the top-level blocks y-sync changed, and still finds their attributes (PR 3027 review 15, finding 5)", () => {
    const before = docOf('<ol><li><p>one</p></li></ol><ol start="3"><li><p>two</p></li></ol>');
    const list = before.child(1);
    // The first list the same object, as y-sync leaves an unchanged block.
    const moved = list.type.create({ ...list.attrs, start: 5 }, list.content);
    const after = before.copy(before.content.replaceChild(1, moved));
    expect(syncStructural(before, after)).toBe(true);
    const same = before.copy(
      before.content.replaceChild(1, list.type.create(list.attrs, list.content)),
    );
    expect(syncStructural(before, same)).toBe(false);
  });
  it("is not when only an item's text changes", () => {
    const edited = "<ul><li><p>one</p></li><li><p>twoX</p></li></ul>";
    expect(syncStructural(docOf(LIST), docOf(edited))).toBe(false);
  });
  it("is not when a paragraph after a list is added or removed (PR 3027 review 8, finding 2)", () => {
    // One schema, as a y-sync's two documents share: equal leaves are equal nodes.
    const { schema } = setup(LIST, "one").e;
    const docOf = (html: string) => {
      const el = document.createElement("div");
      el.innerHTML = html;
      return DOMParser.fromSchema(schema).parse(el);
    };
    expect(syncStructural(docOf(`${LIST}<p>a</p>`), docOf(LIST))).toBe(false);
    expect(syncStructural(docOf(LIST), docOf(`${LIST}<p>a</p>`))).toBe(false);
    expect(syncStructural(docOf(`<p>a</p>${LIST}`), docOf(LIST))).toBe(false);
    // An item added in the list beside it still is.
    const three = "<ul><li><p>one</p></li><li><p>two</p></li><li><p>three</p></li></ul>";
    expect(syncStructural(docOf(`${three}<p>a</p>`), docOf(`${LIST}<p>a</p>`))).toBe(true);
    // The paragraph between two lists gone (an undo of their split): they
    // merge, renumbering the second (PR 3027 review 16, finding 1).
    const split = "<ol><li><p>one</p></li></ol><p></p><ol><li><p>b</p></li></ol>";
    expect(
      syncStructural(docOf(split), docOf("<ol><li><p>one</p></li><li><p>b</p></li></ol>")),
    ).toBe(true);
  });
  it("is not when paragraphs outside lists and quotes split or join", () => {
    expect(
      syncStructural(docOf("<p>one two</p><p>a</p>"), docOf("<p>one</p><p> two</p><p>a</p>")),
    ).toBe(false);
  });
});
