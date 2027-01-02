import { Editor, getSchema } from "@tiptap/core";
import { Schema } from "@tiptap/pm/model";
import { EditorState, Plugin, TextSelection, type Transaction } from "@tiptap/pm/state";
import { describe, expect, it } from "vitest";
import { buildSchemaExtensions } from "../../../src/client/editor/editor-extensions";
import {
  deletesTail,
  deletesUndrawn,
  enterAtTail,
  enterBesideSoft,
  guardSelection,
  guardTail,
  joinsHidden,
  keepsHidden,
  lineEdge,
  onlyCollapsed,
  pageEnter,
  tailedBlocks,
  verticalTarget,
} from "../../../src/client/editor/pmd-page-edit/keys";
import { docLeaves } from "../../../src/client/editor/pmd-page-edit/leaves";
import { slashCommandPluginKey } from "../../../src/client/editor/slash-menu/extension";
import type { ModelBlock } from "../../../src/shared/pmd/page-model";

const schema = new Schema({
  nodes: {
    doc: { content: "block+" },
    paragraph: { group: "block", content: "text*" },
    text: {},
  },
});
const p = (t: string) => schema.node("paragraph", null, t ? [schema.text(t)] : []);
// "aa bb cc" laid out on two lines: "aa bb" and "cc".
const model: ModelBlock = {
  runs: [{ face: 0, size: 10, colour: "000000", features: [], lang: null }],
  length: 8,
  drawn: 8,
  breaks: [],
  text: "aa bb cc",
  lines: [
    {
      page: 0,
      baseline: 10,
      words: [
        { from: 0, to: 2, x: 0, run: 0 },
        { from: 3, to: 5, x: 20, run: 0 },
      ],
    },
    { page: 0, baseline: 20, words: [{ from: 6, to: 8, x: 0, run: 0 }] },
  ],
};

describe("page-editing keys", () => {
  it("Home and End go to the engine line's edges", () => {
    const blocks = [{ pos: 0, model }];
    expect(lineEdge(blocks, 1 + 4, false)).toBe(1);
    expect(lineEdge(blocks, 1 + 4, true)).toBe(1 + 5); // before the break space
    expect(lineEdge(blocks, 1 + 7, false)).toBe(1 + 6);
    expect(lineEdge(blocks, 1 + 7, true)).toBe(1 + 8);
    expect(lineEdge(blocks, 40, true)).toBeNull();
  });

  // doc: [shown "one"] [hidden "two"] [shown "six"]
  const doc = schema.node("doc", null, [p("one"), p("two"), p("six")]);
  const hiddenAt = 5; // "one" is 5 wide
  const at = (pos: number, anchor = pos) =>
    EditorState.create({ doc, selection: TextSelection.create(doc, anchor, pos) });

  it("Backspace and Delete never join into a collapsed block", () => {
    expect(joinsHidden(at(11), [hiddenAt], true)).toBe(true); // start of "six"
    expect(joinsHidden(at(4), [hiddenAt], false)).toBe(true); // end of "one"
    expect(joinsHidden(at(12), [hiddenAt], true)).toBe(false); // mid-word
    expect(joinsHidden(at(11), [], true)).toBe(false);
    // A quote ending in a collapsed leaf, then a paragraph: Backspace at its
    // start reaches that leaf, not the quote (PR 3027 review 2, finding 5).
    const full = getSchema(buildSchemaExtensions());
    const para = (t: string) => full.node("paragraph", null, [full.text(t)]);
    const quoted = full.node("doc", null, [
      full.node("blockquote", null, [para("one"), para("two")]),
      para("six"),
    ]);
    // quote 0; "one" 1..6; "two" 6..11 (hidden at 6); quote ends 12; "six" 12, text at 13.
    const inQuoted = (pos: number) =>
      EditorState.create({ doc: quoted, selection: TextSelection.create(quoted, pos) });
    // The editor moves "six" into the quote whole, joining no text (PR 3027
    // review 13, finding 2), so it is let through.
    expect(joinsHidden(inQuoted(13), [6], true)).toBe(false);
    expect(joinsHidden(inQuoted(13), [1], true)).toBe(false);
    // Delete at the end of a list's last item, a collapsed block after the
    // list: the join reaches it (PR 3027 review 4, finding 1).
    const listed = full.node("doc", null, [
      full.node("bulletList", null, [full.node("listItem", null, [para("item")])]),
      para("secret"),
    ]);
    // list 0; item 1; "item" 2..8; item ends 9; list ends 10; "secret" at 10.
    const inListed = (pos: number) =>
      EditorState.create({ doc: listed, selection: TextSelection.create(listed, pos) });
    // It makes "secret" a new item whole, joining no text (review 13).
    expect(joinsHidden(inListed(7), [10], false)).toBe(false);
    expect(joinsHidden(inListed(7), [], false)).toBe(false);
  });

  // PR 3027 review 13, finding 2: past a container's edge the key is let
  // through, and the editor's own key there either keeps the collapsed leaf
  // whole or makes a change the mode's filter refuses.
  it("lets a key at a container's edge through, where the editor keeps a collapsed leaf whole or the filter refuses", () => {
    const table = "<table><tr><td><p>tt</p></td></tr></table>";
    const code = "<pre><code>cc</code></pre>";
    let deep = "<p>deep</p>";
    for (let k = 0; k < 16; k++) deep = `<ul><li>${deep}</li></ul>`;
    const cases: [string, string, "Delete" | "Backspace", boolean][] = [
      [`<ul><li><p>aa</p></li><li>${code}<p>xx</p></li></ul>`, "aa", "Delete", false],
      [`<ul><li><p>aa</p></li><li>${table}<p>xx</p></li></ul>`, "aa", "Delete", false],
      [`<ul><li><p>aa</p>${code}</li></ul><p>pp</p>`, "pp", "Backspace", false],
      [`<ul><li><p>aa</p>${table}</li></ul><p>pp</p>`, "pp", "Backspace", false],
      [`<blockquote><p>qq</p></blockquote>${code}`, "qq", "Delete", false],
      [`<blockquote><p>qq</p>${code}</blockquote><p>pp</p>`, "pp", "Backspace", false],
      [`<ul><li><p>aa</p></li></ul>${code}`, "aa", "Delete", false],
      [`<ul><li><p>aa</p></li><li><ul><li>${code}</li></ul></li></ul>`, "aa", "Delete", false],
      [`${code}<ul><li><p>aa</p></li></ul>`, "aa", "Backspace", false],
      [`${deep}<p>pp</p>`, "pp", "Backspace", false],
      // A collapsed sibling: swallowed, as on master (the key could select it).
      [`${code}<p>pp</p>`, "pp", "Backspace", true],
      [`<p>pp</p>${table}`, "pp", "Delete", true],
      [`<ul><li><p>aa</p>${code}</li></ul>`, "aa", "Delete", true],
    ];
    for (const [html, text, key, swallowed] of cases) {
      const element = document.createElement("div");
      const e = new Editor({ element, content: html, extensions: buildSchemaExtensions() });
      let caret = -1;
      e.state.doc.descendants((n, p) => {
        if (caret < 0 && n.isText && n.text === text)
          caret = key === "Delete" ? p + text.length : p;
      });
      e.view.dispatch(e.state.tr.setSelection(TextSelection.create(e.state.doc, caret))); // selection-ok: test
      const leaf = docLeaves(e.state.doc).find(
        (l) => l.capped || !/^(paragraph|heading)$/.test(l.node.type.name),
      );
      const hidden = leaf?.pos ?? -1;
      expect(joinsHidden(e.state, [hidden], key === "Backspace"), html).toBe(swallowed);
      // The editor's own key: each change it makes keeps the leaf whole, or
      // the filter (`keepsHidden`) refuses it.
      const trs: Transaction[] = [];
      e.on("transaction", ({ transaction }) => trs.push(transaction));
      e.commands.keyboardShortcut(key);
      for (const tr of trs.filter((t) => t.docChanged)) {
        if (!keepsHidden(tr, [hidden], [])) continue;
        let kept = false;
        tr.doc.descendants((n) => {
          kept ||= leaf !== undefined && n.eq(leaf.node as never);
        });
        expect(kept, `${html}: allowed, so kept whole`).toBe(true);
      }
      e.destroy();
    }
  });

  it("lets Backspace lift an item or quote's first leaf after a collapsed block (PR 3027 review 11, finding 2)", () => {
    const full = getSchema(buildSchemaExtensions());
    const para = (t: string) => full.node("paragraph", null, [full.text(t)]);
    const code = full.node("codeBlock", null, [full.text("x")]);
    const item = (t: string) => full.node("listItem", null, [para(t)]);
    for (const doc of [
      full.node("doc", null, [code, full.node("bulletList", null, [item("item")])]),
      full.node("doc", null, [code, full.node("blockquote", null, [para("item")])]),
      full.node("doc", null, [
        full.node("bulletList", null, [
          full.node("listItem", null, [para("one"), code]),
          item("item"),
        ]),
      ]),
    ]) {
      let at = -1;
      doc.descendants((n, p) => {
        if (at < 0 && n.isText && n.text === "item") at = p;
      });
      const hidden = docLeaves(doc).find((l) => l.node.type.name === "codeBlock")?.pos ?? -1;
      const state = EditorState.create({ doc, selection: TextSelection.create(doc, at) });
      expect(joinsHidden(state, [hidden], true)).toBe(false);
    }
  });

  it("lets Backspace after a list nested past the cap through, to the filter (PR 3027 review 10, finding 7; review 13)", () => {
    const full = getSchema(buildSchemaExtensions());
    const para = (t: string) => full.node("paragraph", null, [full.text(t)]);
    let deep = full.node("bulletList", null, [full.node("listItem", null, [para("deep")])]);
    for (let k = 1; k < 16; k++)
      deep = full.node("bulletList", null, [full.node("listItem", null, [deep])]);
    const doc = full.node("doc", null, [deep, para("after")]);
    const capped = docLeaves(doc).find((l) => l.capped);
    expect(capped).toBeDefined();
    const after = doc.content.size - "after".length - 1;
    const state = EditorState.create({ doc, selection: TextSelection.create(doc, after) });
    // Let through: the list keymap moves "after" into the deepest item, past
    // the cap, a change the filter refuses (PR 3027 review 13, finding 2).
    expect(joinsHidden(state, [capped?.pos ?? -1], true)).toBe(false);
  });

  it("lets Backspace through inside a nested block or in an empty one", () => {
    const nested = new Schema({
      nodes: {
        doc: { content: "block+" },
        paragraph: { group: "block", content: "text*" },
        quote: { group: "block", content: "paragraph+" },
        text: {},
      },
    });
    const np = (t: string) => nested.node("paragraph", null, t ? [nested.text(t)] : []);
    // [p "one"] [quote [p "a"] [p "b"]] [p ""]: "one" collapsed.
    const d2 = nested.node("doc", null, [
      np("one"),
      nested.node("quote", null, [np("a"), np("b")]),
      np(""),
    ]);
    const st2 = (pos: number) =>
      EditorState.create({ doc: d2, selection: TextSelection.create(d2, pos) });
    expect(joinsHidden(st2(7), [0], true)).toBe(true); // start of "a": the quote's top edge
    expect(joinsHidden(st2(10), [0], true)).toBe(false); // start of "b", inside the quote
    const q = 5 + d2.child(1).nodeSize;
    expect(joinsHidden(st2(q + 1), [5], true)).toBe(false); // the empty block after
  });

  it("keeps the caret and a forward delete out of a heading's hidden {#id}", () => {
    // [p "Ab {#x}"] [p "cd"]: drawn text ends at 3 ("Ab "), the id runs to 7.
    const d = schema.node("doc", null, [p("Ab {#x}"), p("cd")]);
    const tailed: ModelBlock = {
      ...model,
      length: 7,
      drawn: 3,
      text: "Ab {#x}",
      lines: [{ page: 0, baseline: 10, words: [{ from: 0, to: 2, x: 0, run: 0 }] }],
    };
    const blocks = [{ pos: 0, model: tailed }];
    const st = (head: number, anchor = head) =>
      EditorState.create({ doc: d, selection: TextSelection.create(d, anchor, head) });
    const sel = (tr: ReturnType<typeof guardTail>) =>
      tr && [tr.selection.anchor, tr.selection.head];
    // A click in the id: back to where the drawn text ends (position 1 + 3).
    expect(sel(guardTail(st(6), blocks, false, 2))).toEqual([4, 4]);
    // ArrowRight from the drawn end: on past the heading, into "cd".
    expect(sel(guardTail(st(5), blocks, false, 4))).toEqual([10, 10]);
    // A selection's end too; a remote change and one outside are left alone.
    expect(sel(guardTail(st(8, 2), blocks, false, 9))).toEqual([2, 4]);
    expect(guardTail(st(6), blocks, true, 2)).toBeNull();
    expect(guardTail(st(4), blocks, false, 2)).toBeNull();
    // Delete at the drawn end would take the id's first character.
    expect(deletesTail(st(4), blocks)).toBe(true);
    expect(deletesTail(st(3), blocks)).toBe(false);
    expect(deletesTail(st(4, 2), blocks)).toBe(false);
  });

  it("moves this window's caret out of a collapsed block, never a remote one", () => {
    const tr = guardSelection(at(7), [hiddenAt], false);
    expect(tr?.selection.head).toBe(11);
    expect(guardSelection(at(7), [hiddenAt], true)).toBeNull();
    expect(guardSelection(at(2), [hiddenAt], false)).toBeNull();
    // Two collapsed blocks in a row are both skipped.
    const doc2 = schema.node("doc", null, [p("one"), p("two"), p("ten"), p("six")]);
    const st2 = EditorState.create({ doc: doc2, selection: TextSelection.create(doc2, 7) });
    expect(guardSelection(st2, [5, 10], false)?.selection.head).toBe(16);
    // A backwards selection leaves towards the block before.
    expect(guardSelection(at(7, 12), [hiddenAt], false)?.selection.head).toBe(4);
    // A caret moved left into it (ArrowLeft from "six") goes on to "one".
    expect(guardSelection(at(9), [hiddenAt], false, 11)?.selection.head).toBe(4);
  });

  it("ArrowUp/Down go to the nearest x on the engine line, across hidden blocks only", () => {
    const xAt = (pos: number) => (pos - 1) * 10; // ten px a character, in block 0
    const blocks = [{ pos: 0, model, nodeSize: 10 }];
    expect(verticalTarget(blocks, 1 + 4, 1, 40, xAt)).toBe(1 + 6); // nearest of 6..8
    expect(verticalTarget(blocks, 1 + 7, -1, 40, xAt)).toBe(1 + 4);
    expect(verticalTarget(blocks, 1 + 7, 1, 40, xAt)).toBeNull(); // no block below
    const two = [
      { pos: 0, model, nodeSize: 10 },
      { pos: 20, model, nodeSize: 10 },
    ];
    expect(verticalTarget(two, 1 + 7, 1, 0, xAt)).toBeNull(); // something drawn between
    expect(verticalTarget(two, 1 + 7, 1, 0, xAt, () => true)).toBe(21);
    expect(onlyCollapsed(doc, [5], 5, 10)).toBe(true);
    expect(onlyCollapsed(doc, [5], 0, 10)).toBe(false);
    // No leaf between (nothing, or only containers' edges): adjacent, as
    // `verticalTarget` reads it (PR 3027 review 2, finding 1).
    expect(onlyCollapsed(doc, [5], 5, 5)).toBe(true);
    const full = getSchema(buildSchemaExtensions());
    const item = (t: string) =>
      full.node("bulletList", null, [
        full.node("listItem", null, [full.node("paragraph", null, [full.text(t)])]),
      ]);
    const lists = full.node("doc", null, [item("one"), item("two")]);
    // From the end of "one"'s paragraph to the start of "two"'s: edges only.
    expect(onlyCollapsed(lists, [], 7, 11)).toBe(true);
  });
});

describe("what the reader cannot see", () => {
  // [shown "one"] [hidden "two"] [shown "six"], and a tailed "Ab {#x}".
  const doc = schema.node("doc", null, [p("one"), p("two"), p("six")]);
  const st = EditorState.create({ doc });
  const collapsed = [5];

  it("refuses a change inside a collapsed block, allows one that deletes it whole", () => {
    expect(keepsHidden(st.tr.insertText("x", 3), collapsed, [])).toBe(true);
    expect(keepsHidden(st.tr.insertText("x", 7), collapsed, [])).toBe(false);
    // A word delete or a join across the boundary into it.
    expect(keepsHidden(st.tr.delete(4, 7), collapsed, [])).toBe(false);
    expect(keepsHidden(st.tr.join(10), collapsed, [])).toBe(false);
    // A selection across it, typed over, keeps neither end of it: deleted whole.
    expect(keepsHidden(st.tr.insertText("x", 3, 13), collapsed, [])).toBe(true);
    expect(keepsHidden(st.tr.delete(5, 10), collapsed, [])).toBe(true);
  });

  it("refuses deleting a collapsed block on a page still loading, near the view (plan 4.4 §3)", () => {
    const whole = st.tr.delete(5, 10);
    // On page 3: refused while page 3 is in the window undrawn, allowed otherwise.
    expect(deletesUndrawn(whole, collapsed, [[3]], new Set([3]))).toBe(true);
    expect(deletesUndrawn(whole, collapsed, [[3]], new Set([4]))).toBe(false);
    expect(deletesUndrawn(whole, collapsed, [[3]], new Set())).toBe(false);
    // Unknown pages fail closed while any near page is undrawn.
    expect(deletesUndrawn(whole, collapsed, [null], new Set([9]))).toBe(true);
    expect(deletesUndrawn(whole, collapsed, [null], new Set())).toBe(false);
    // An edit that leaves it alone is not this check's.
    expect(deletesUndrawn(st.tr.insertText("x", 3), collapsed, [null], new Set([3]))).toBe(false);
    // A selection across it, typed over, deletes it whole: refused too.
    expect(deletesUndrawn(st.tr.insertText("x", 3, 13), collapsed, [[3]], new Set([3]))).toBe(true);
  });

  const tailed: ModelBlock = {
    ...model,
    length: 7,
    drawn: 3,
    text: "Ab {#x}",
    lines: [{ page: 0, baseline: 10, words: [{ from: 0, to: 2, x: 0, run: 0 }] }],
  };
  const d = schema.node("doc", null, [p("Ab {#x}"), p("cd")]);
  const ts = EditorState.create({ doc: d });
  const tails = tailedBlocks(d, [{ pos: 0, model: tailed }]);

  it("keeps a heading's hidden {#id} ending its heading", () => {
    expect(tails).toHaveLength(1);
    expect(tails[0].tail).toBe("{#x}");
    expect(keepsHidden(ts.tr.insertText("Z", 4), [], tails)).toBe(true);
    expect(keepsHidden(ts.tr.split(4), [], tails)).toBe(false);
    // Enter at its start puts a block before it; a split mid-text keeps the
    // id in the part that ends with it.
    expect(keepsHidden(ts.tr.split(1), [], tails)).toBe(true);
    expect(keepsHidden(ts.tr.split(2), [], tails)).toBe(true); // "A" | "b {#x}"
    expect(keepsHidden(ts.tr.split(3), [], tails)).toBe(false); // "Ab" | " {#x}": only a space
    expect(keepsHidden(ts.tr.delete(4, 6), [], tails)).toBe(false);
    expect(keepsHidden(ts.tr.delete(0, 9), [], tails)).toBe(true);
  });

  it("lets an empty block after a tailed heading join back into it", () => {
    const d3 = schema.node("doc", null, [p("Ab {#x}"), p("")]);
    const t3 = tailedBlocks(d3, [{ pos: 0, model: tailed }]);
    const st3 = EditorState.create({ doc: d3 });
    expect(keepsHidden(st3.tr.join(9), [], t3)).toBe(true);
  });

  it("Enter at the drawn end opens a paragraph after the heading", () => {
    const at4 = EditorState.create({ doc: d, selection: TextSelection.create(d, 4) });
    const tr = enterAtTail(at4, [{ pos: 0, model: tailed }]);
    expect(tr?.doc.child(0).textContent).toBe("Ab {#x}");
    expect(tr?.doc.child(1).content.size).toBe(0);
    expect(tr?.selection.head).toBe(10);
    // From the last word's end ("Ab", where End stops) too.
    const at3 = EditorState.create({ doc: d, selection: TextSelection.create(d, 3) });
    expect(enterAtTail(at3, [{ pos: 0, model: tailed }])?.doc.child(0).textContent).toBe("Ab {#x}");
    const at2 = EditorState.create({ doc: d, selection: TextSelection.create(d, 2) });
    expect(enterAtTail(at2, [{ pos: 0, model: tailed }])).toBeNull();
  });

  it("Enter at a list item heading's drawn end starts a new item, as the editor's Enter does (PR 3027 review 17, finding 1)", () => {
    const full = getSchema(buildSchemaExtensions());
    const heading = full.node("heading", { level: 2 }, [full.text("Ab {#x}")]);
    const more = full.node("paragraph", null, [full.text("more")]);
    const doc = full.node("doc", null, [
      full.node("bulletList", null, [full.node("listItem", null, [heading, more])]),
    ]);
    // list 0, item 1, heading 2; "Ab" ends at 2 + 1 + 2.
    const state = EditorState.create({ doc, selection: TextSelection.create(doc, 5) });
    const tr = enterAtTail(state, [{ pos: 2, model: tailed }]);
    const list = tr?.doc.child(0);
    expect(list?.childCount).toBe(2);
    expect(list?.child(0).childCount).toBe(1);
    expect(list?.child(0).child(0).textContent).toBe("Ab {#x}");
    expect(list?.child(1).child(0).content.size).toBe(0);
    expect(list?.child(1).child(1).textContent).toBe("more");
    expect(tr?.selection.$head.parent).toBe(list?.child(1).child(0));
    // In a checkbox item, the new item is an unticked one, as the editor's
    // Enter makes it (PR 3027 review 18, finding 1).
    const ticked = full.node("doc", null, [
      full.node("bulletList", null, [full.node("listItem", { checked: true }, [heading, more])]),
    ]);
    const st2 = EditorState.create({ doc: ticked, selection: TextSelection.create(ticked, 5) });
    const items = enterAtTail(st2, [{ pos: 2, model: tailed }])?.doc.child(0);
    expect(items?.child(0).attrs.checked).toBe(true);
    expect(items?.child(1).attrs.checked).toBe(false);
    expect(list?.child(1).attrs.checked).toBeNull();
    // A loose list stays loose: the new item keeps `spread` (PR 3027 review 20, finding 1).
    const loose = full.node("doc", null, [
      full.node("bulletList", null, [full.node("listItem", { spread: true }, [heading, more])]),
    ]);
    const st3 = EditorState.create({ doc: loose, selection: TextSelection.create(loose, 5) });
    expect(
      enterAtTail(st3, [{ pos: 2, model: tailed }])
        ?.doc.child(0)
        .child(1).attrs.spread,
    ).toBe(true);
  });

  describe("enterBesideSoft (Windows hand test of PR 3027; review 21)", () => {
    const full = getSchema(buildSchemaExtensions());
    const para = (t: string) => full.node("paragraph", null, [full.text(t)]);
    const at = (doc: ReturnType<typeof full.node>, pos: number) =>
      EditorState.create({ doc, selection: TextSelection.create(doc, pos) });
    const texts = (n: { forEach: (f: (c: { textContent: string }) => void) => void }) => {
      const out: string[] = [];
      n.forEach((c) => out.push(c.textContent));
      return out;
    };
    it("splits where the line end was, before or after it, the caret in the new paragraph", () => {
      const doc = full.node("doc", null, [para("one.\ntwo.")]);
      for (const pos of [5, 6]) {
        const tr = enterBesideSoft(at(doc, pos));
        expect(texts(tr!.doc)).toEqual(["one.", "two."]);
        expect(tr!.selection.$head.parent.textContent).toBe("two.");
        expect(tr!.selection.$head.parentOffset).toBe(0);
      }
    });
    it("takes every line end touching the caret (review 23)", () => {
      const doc = full.node("doc", null, [para("a\n\nb")]);
      for (const pos of [2, 3, 4])
        expect(texts(enterBesideSoft(at(doc, pos))!.doc)).toEqual(["a", "b"]);
    });
    it("is null away from a line end, in a code block, and in a raw paragraph", () => {
      const doc = full.node("doc", null, [para("one.\ntwo.")]);
      expect(enterBesideSoft(at(doc, 3))).toBeNull();
      const code = full.node("doc", null, [full.node("codeBlock", null, [full.text("a\nb")])]);
      expect(enterBesideSoft(at(code, 2))).toBeNull();
      const raw = full.node("doc", null, [
        full.node("paragraph", { markdownRaw: "one.\ntwo." }, [full.text("one.\ntwo.")]),
      ]);
      expect(enterBesideSoft(at(raw, 5))).toBeNull();
      const html = full.node("doc", null, [
        full.node("paragraph", { markdownHtml: true }, [full.text("<div>\n*x*")]),
      ]);
      expect(enterBesideSoft(at(html, 6))).toBeNull();
    });
    it("leaves Enter to an open slash menu (review 22)", () => {
      const doc = full.node("doc", null, [para("one.\ntwo.")]);
      const open = (active: unknown) =>
        EditorState.create({
          doc,
          selection: TextSelection.create(doc, 5),
          plugins: [
            new Plugin({
              key: slashCommandPluginKey,
              state: { init: () => ({ active, dismissedKey: null }), apply: (_, v) => v },
            }),
          ],
        });
      expect(pageEnter(open(null), [])).not.toBeNull();
      expect(pageEnter(open({ items: [], selectedIndex: 0 }), [])).toBeNull();
    });
    it("in a list item, a new item with the item's attributes, a checkbox one unticked", () => {
      const list = (attrs: Record<string, unknown>) =>
        full.node("doc", null, [
          full.node("bulletList", null, [full.node("listItem", attrs, [para("one.\ntwo.")])]),
        ]);
      // list 0, item 1, paragraph 2: the line end at 2 + 1 + 4.
      const tr = enterBesideSoft(at(list({ checked: true, spread: true }), 7));
      const items = tr!.doc.child(0);
      expect(texts(items)).toEqual(["one.", "two."]);
      expect(items.child(1).attrs.checked).toBe(false);
      expect(items.child(1).attrs.spread).toBe(true);
      expect(tr!.selection.$head.parent.textContent).toBe("two.");
      expect(tr!.selection.$head.parentOffset).toBe(0);
    });
    it("at a ticked item's later paragraph's start, the tick stays with the item's text (merge review)", () => {
      const doc = full.node("doc", null, [
        full.node("bulletList", null, [
          full.node("listItem", { checked: true }, [para("task"), para("\nmore")]),
        ]),
      ]);
      // list 0, item 1, "task" 2..8, the second paragraph's line end at 9.
      const items = enterBesideSoft(at(doc, 10))!.doc.child(0);
      expect(items.child(0).attrs.checked).toBe(true);
      expect(items.child(0).firstChild?.textContent).toBe("task");
      expect(items.child(1).attrs.checked).toBe(false);
      expect(items.child(1).textContent).toBe("more");
    });
    it("at a ticked item's start, the text keeps its tick and the empty item above is unticked (merge review)", () => {
      const doc = full.node("doc", null, [
        full.node("bulletList", null, [
          full.node("listItem", { checked: true }, [
            full.node("paragraph", null, [full.text("\ntask.")]),
          ]),
        ]),
      ]);
      // list 0, item 1, paragraph 2: the line end at 3, the caret before or after it.
      for (const pos of [3, 4]) {
        const items = enterBesideSoft(at(doc, pos))!.doc.child(0);
        expect(texts(items)).toEqual(["", "task."]);
        expect(items.child(0).attrs.checked).toBe(false);
        expect(items.child(1).attrs.checked).toBe(true);
      }
    });
  });
});
