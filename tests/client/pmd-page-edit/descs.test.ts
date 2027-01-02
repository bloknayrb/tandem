/**
 * `descs.ts` reads ProseMirror's internal view descs (`docView.children`,
 * `size`, `domFromPos`, `matchesNode`). These tests fail when a
 * prosemirror-view update drops or reshapes one, which would otherwise only
 * make every re-layout measure every block again.
 */
import { Editor } from "@tiptap/core";
import type { Node as PmNode } from "@tiptap/pm/model";
import { afterEach, describe, expect, it } from "vitest";
import { buildSchemaExtensions } from "../../../src/client/editor/editor-extensions";
import { blockDescs, keptCheck, unkept } from "../../../src/client/editor/pmd-page-edit/descs";
import { docLeaves } from "../../../src/client/editor/pmd-page-edit/leaves";

const editors: Editor[] = [];
afterEach(() => {
  for (const e of editors.splice(0)) e.destroy();
});

function setup(
  content = "<p>alpha beta</p><h2>a heading</h2><p>one <strong>bold</strong> word</p>",
) {
  const element = document.createElement("div");
  document.body.appendChild(element);
  const e = new Editor({
    element,
    content,
    extensions: buildSchemaExtensions(),
  });
  editors.push(e);
  return e;
}

describe("blockDescs", () => {
  it("files a desc whose node only equals the child, as ProseMirror keeps it after a y-sync", () => {
    const e = setup();
    const children = (e.view as unknown as { docView: { children: { node: PmNode }[] } }).docView
      .children;
    const real = children[1].node;
    // An equal node, another object: what a desc kept by findNodeMatch holds.
    children[1].node = real.type.create(real.attrs, real.content, real.marks);
    try {
      const descs = blockDescs(e.view)!;
      const starts: number[] = [];
      e.state.doc.forEach((_n, pos) => starts.push(pos));
      expect([...descs.keys()]).toEqual(starts);
    } finally {
      children[1].node = real;
    }
  });

  it("fails closed on a list whose desc has no children to walk (PR 3027 review 11, finding 3)", () => {
    const e = setup("<p>alpha</p><ul><li><p>one</p></li></ul>");
    const children = (e.view as unknown as { docView: { children: { children: unknown }[] } })
      .docView.children;
    expect(blockDescs(e.view)).not.toBeNull();
    const real = children[1].children;
    children[1].children = undefined;
    try {
      expect(blockDescs(e.view)).toBeNull();
    } finally {
      children[1].children = real;
    }
  });

  it("skips a desc not for the document's own child, and later starts stay right", () => {
    const e = setup();
    const children = (e.view as unknown as { docView: { children: { node: unknown }[] } }).docView
      .children;
    const real = children[0].node;
    // As mid-update: the first desc's node is no longer the doc's first child
    // (and its size differs from that child's).
    children[0].node = e.state.doc.child(2);
    try {
      const descs = blockDescs(e.view)!;
      const starts: number[] = [];
      e.state.doc.forEach((_n, pos) => starts.push(pos));
      expect([...descs.keys()]).toEqual(starts.slice(1));
      starts.slice(1).forEach((pos, i) => {
        expect(descs.get(pos)!.el).toBe(e.view.dom.children[i + 1]);
      });
    } finally {
      children[0].node = real;
    }
  });

  it("finds every top-level block's own element by its start", () => {
    const e = setup();
    const descs = blockDescs(e.view);
    expect(descs).not.toBeNull();
    const starts: number[] = [];
    e.state.doc.forEach((_n, pos) => starts.push(pos));
    expect([...descs!.keys()]).toEqual(starts);
    for (const pos of starts) expect(descs!.get(pos)!.el).toBe(e.view.nodeDOM(pos));
    // Without making a desc: by a search, and by a walk forward.
    const walk = descs!.walker();
    for (const pos of starts) {
      expect(descs!.elAt(pos)).toBe(e.view.nodeDOM(pos));
      expect(walk(pos)).toBe(e.view.nodeDOM(pos));
    }
    expect(descs!.elAt(starts[1] + 1)).toBeUndefined();
    // Asked out of order, the walk still answers.
    expect(walk(starts[0])).toBe(e.view.nodeDOM(starts[0]));
  });

  it("resolves a position inside a block as view.domAtPos does", () => {
    const e = setup();
    const descs = blockDescs(e.view)!;
    e.state.doc.forEach((node, pos) => {
      for (let i = 0; i <= node.content.size; i++) {
        const own = descs.get(pos)!.domFromPos(i, 1);
        const pm = e.view.domAtPos(pos + 1 + i, 1);
        expect([own.node, own.offset]).toEqual([pm.node, pm.offset]);
      }
    });
  });

  it("files each list item's and quote's paragraph as docLeaves walks them, not the lists", () => {
    const e = setup(
      "<p>before</p><ul><li><p>one</p><ol><li><p>deep</p></li></ol></li><li><p>two</p></li></ul>" +
        "<blockquote><p>quoted</p></blockquote><p>after</p>",
    );
    const descs = blockDescs(e.view)!;
    const leaves = docLeaves(e.state.doc).map((l) => l.pos);
    expect([...descs.keys()]).toEqual(leaves);
    expect(leaves).toHaveLength(6);
    for (const pos of leaves) {
      expect(descs.get(pos)!.el).toBe(e.view.nodeDOM(pos));
      const own = descs.get(pos)!.domFromPos(1, 1);
      const pm = e.view.domAtPos(pos + 2, 1);
      expect([own.node, own.offset]).toEqual([pm.node, pm.offset]);
    }
  });

  it("keeps the other items' DOM matched when a new item is added", () => {
    const e = setup("<ul><li><p>one</p></li><li><p>two</p></li><li><p>three</p></li></ul>");
    const before = blockDescs(e.view)!;
    const [one, two, three] = docLeaves(e.state.doc).map((l) => l.pos);
    const was = [one, two, three].map((p) => before.get(p)!.state);
    // Enter at the end of "one": a new item after it.
    e.commands.setTextSelection(one + 4); // selection-ok: a test places the caret
    e.commands.splitListItem("listItem");
    const now = docLeaves(e.state.doc).map((l) => l.pos);
    expect(now).toHaveLength(4);
    const after = blockDescs(e.view)!;
    // "two" and "three" moved by the new item's size, and still match.
    expect(after.get(now[2])!.matches(was[1])).toBe(true);
    expect(after.get(now[3])!.matches(was[2])).toBe(true);
  });

  it("matches the DOM a length was read on until that block is edited", () => {
    const e = setup();
    const before = blockDescs(e.view)!;
    const second = [...before.keys()][1];
    const was = before.get(second)!.state;
    const first = before.get(0)!.state;
    expect(blockDescs(e.view)!.get(second)!.matches(was)).toBe(true);
    e.view.dispatch(e.state.tr.insertText("x", second + 2));
    const after = blockDescs(e.view)!;
    expect(after.get(second)!.matches(was)).toBe(false);
    expect(after.get(0)!.matches(first)).toBe(true);
  });
});

describe("unkept", () => {
  it("without descs, keeps every length within a layout and drops them after a new one", () => {
    const known = new Map([["pmd-pe-x1", {}]]);
    const paired = [{ prefix: "pmd-pe-x1", pos: 0 }];
    expect(unkept(known, paired, null, null, false)).toEqual([]);
    expect(unkept(known, paired, null, null, true)).toEqual(["pmd-pe-x1"]);
  });

  it("checks in full only the prefixes named, without descs too", () => {
    const known = new Map([
      ["pmd-pe-x1", {}],
      ["pmd-pe-x2", {}],
    ]);
    const paired = [
      { prefix: "pmd-pe-x1", pos: 0 },
      { prefix: "pmd-pe-x2", pos: 5 },
    ];
    expect(unkept(known, paired, null, null, new Set(["pmd-pe-x2"]))).toEqual(["pmd-pe-x2"]);
  });
});

describe("keptCheck", () => {
  it("after a new layout, leaves the blocks not paired unchecked until they pair again", () => {
    const known = new Map([
      ["pmd-pe-x1", {}],
      ["pmd-pe-x2", {}],
    ]);
    const one = [{ prefix: "pmd-pe-x1", pos: 0 }];
    const live = new Set(["pmd-pe-x1"]);
    const first = keptCheck(known, new Set(), one, live, null, null, true);
    expect(first.unchecked).toEqual(new Set(["pmd-pe-x2"]));
    // x2 pairs again within the layout: checked in full (no desc: dropped).
    const both = [...one, { prefix: "pmd-pe-x2", pos: 5 }];
    const next = keptCheck(
      known,
      first.unchecked,
      both,
      new Set(["pmd-pe-x1", "pmd-pe-x2"]),
      null,
      null,
      false,
    );
    expect(next.dropped).toEqual(["pmd-pe-x2"]);
    expect(next.unchecked.size).toBe(0);
  });
});
