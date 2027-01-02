/**
 * The window's leaves (lists-and-quotes plan, L2a, L2b). The window walks every
 * container, and must find the same leaves, in the same order and contexts, as
 * the pages worker finds in the server's Y.Doc (one shared walker, leaf-walk.ts).
 * With no containers its leaves are its top-level blocks.
 */
import { readdirSync, readFileSync } from "node:fs";
import { getSchema } from "@tiptap/core";
import { DOMParser } from "@tiptap/pm/model";
import { yXmlFragmentToProseMirrorRootNode } from "@tiptap/y-tiptap";
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { buildSchemaExtensions } from "../../../src/client/editor/editor-extensions";
import {
  docLeaves,
  leafAt,
  leafBetween,
  leafDepth,
  leafElement,
  leafElementAt,
  leafLayoutKeys,
  nextLeafElement,
  tooDeep,
  WINDOW_CONTAINERS,
} from "../../../src/client/editor/pmd-page-edit/leaves";
import { editEndNote } from "../../../src/client/editor/pmd-page-edit/why-note";
import { mdastToYDoc } from "../../../src/server/file-io/mdast-ydoc";
import { EDITOR_NODES } from "../../../src/server/file-io/pmd/block-runs";
import { loadPmd } from "../../../src/server/file-io/pmd/file";
import { editorBlocks } from "../../../src/server/file-io/pmd-block-text";
import { CONTAINERS, leavesOf } from "../../../src/shared/pmd/leaf-walk";

const schema = getSchema(buildSchemaExtensions());

function both(path: string) {
  const ydoc = new Y.Doc();
  mdastToYDoc(ydoc, loadPmd(readFileSync(path, "utf8")).tree);
  const doc = yXmlFragmentToProseMirrorRootNode(ydoc.getXmlFragment("default"), schema);
  return { ydoc, doc };
}

const SAMPLES = ["tests/fixtures/pmd-samples", "tests/fixtures/pmd"].flatMap((d) =>
  readdirSync(d)
    .filter((n) => n.endsWith(".pmd"))
    .map((n) => `${d}/${n}`),
);

describe("the window's leaves", () => {
  it("walks every container, and are the top-level blocks with none", () => {
    expect(WINDOW_CONTAINERS).toBe(CONTAINERS);
    const { doc } = both("tests/fixtures/pmd-samples/7-everyday-plan.pmd");
    const top: number[] = [];
    doc.forEach((_n, pos) => top.push(pos));
    const none = new Set<string>();
    expect(docLeaves(doc, none).map((l) => l.pos)).toEqual(top);
    expect(docLeaves(doc, none).every((l) => l.context.length === 0)).toBe(true);
    expect(docLeaves(doc)).toBe(docLeaves(doc)); // once per document
    expect(docLeaves(doc).length).toBeGreaterThan(top.length); // it has lists
  });

  it.each(SAMPLES)("match the pages worker's on %s, with every container walked", (path) => {
    const { ydoc, doc } = both(path);
    const server = leavesOf(editorBlocks(ydoc).nodes ?? [], EDITOR_NODES);
    const window = docLeaves(doc, CONTAINERS);
    expect(window.map((l) => [l.node.type.name, l.context])).toEqual(
      server.map((l) => [l.node.type, l.context]),
    );
    // Each leaf's position is where that node sits.
    for (const l of window) expect(doc.nodeAt(l.pos)).toBe(l.node);
  });

  it("finds the leaf holding a position: a top-level block at depth 1", () => {
    const { doc } = both("tests/fixtures/pmd-samples/7-everyday-plan.pmd");
    const first = docLeaves(doc).find((l) => l.context.length === 0 && l.pos > 0)!;
    const $in = doc.resolve(first.pos + 1);
    expect(leafDepth($in)).toBe(1);
    expect(leafAt($in)).toEqual({
      pos: first.pos,
      end: first.pos + first.node.nodeSize,
      node: first.node,
    });
    expect(leafAt(doc.resolve(0))).toBeNull();
  });

  it("finds a click's leaf element: the first non-container below the root, nothing outside", () => {
    const root = document.createElement("div");
    root.innerHTML =
      "<p>one <b>two</b></p><ul><li><p>three</p></li><li></li></ul>" +
      "<table><tbody><tr><td><ul><li><p>cell</p></li></ul></td></tr></tbody></table>";
    const outside = document.createElement("p");
    const [p, ul, table] = [...root.children];
    expect(leafElement(p.querySelector("b"), root)).toBe(p);
    // An item's paragraph is its own leaf; an empty item holds none.
    expect(leafElement(ul.querySelector("p"), root)).toBe(ul.querySelector("p"));
    expect(leafElement(ul.children[1], root)).toBeNull();
    // A list in a table cell is the table's: the table is the leaf.
    expect(leafElement(table.querySelector("p"), root)).toBe(table);
    expect(leafElement(root, root)).toBeNull();
    expect(leafElement(outside, root)).toBeNull();
    expect(leafElement(null, root)).toBeNull();
  });

  it("finds the leaf under a click that lands on a list or item itself (PR 3027 review 15, finding 6)", () => {
    const root = document.createElement("div");
    root.innerHTML = "<ul><li><p>one</p></li><li><p>two</p></li></ul><p>after</p>";
    const ul = root.children[0];
    const [one, two] = [...ul.querySelectorAll("p")];
    const bottom = (el: Element, b: number) => {
      el.getBoundingClientRect = () => ({ bottom: b }) as DOMRect;
    };
    bottom(one, 20);
    bottom(two, 50);
    // In the band between the items (y 30): the item below's leaf.
    expect(leafElementAt(ul, root, 30)).toBe(two);
    expect(leafElementAt(ul.children[0], root, 10)).toBe(one);
    // Below every leaf of the list: none of its.
    expect(leafElementAt(ul, root, 60)).toBeNull();
    // A leaf's own target is as `leafElement` finds it.
    expect(leafElementAt(one, root, 999)).toBe(one);
  });

  it("gives a click on a task item's checkbox to the item's own leaf (PR 3027 review 9, finding 4)", () => {
    const root = document.createElement("div");
    root.innerHTML =
      '<ul><li data-checked="false"><label class="tandem-list-checkbox ProseMirror-widget" contenteditable="false"><input type="checkbox"></label>' +
      "<div><p>task</p></div></li></ul><p>after</p>";
    const label = root.querySelector("label") as Element;
    const leaf = leafElement(label.querySelector("input"), root);
    expect(leaf).toBe(root.querySelector("li > div"));
    expect(leafElement(label, root)).toBe(leaf);
    // A non-editable node view in a quote is its own leaf (review 10, finding 4).
    root.innerHTML =
      '<blockquote><p>said</p><figure contenteditable="false"><img></figure></blockquote>';
    const figure = root.querySelector("figure") as Element;
    expect(leafElement(figure.querySelector("img"), root)).toBe(figure);
  });

  it("finds the next leaf in document order, into and out of items (PR 3027 review 1, finding 5)", () => {
    const root = document.createElement("div");
    root.innerHTML =
      '<p id="a">a</p><ul><li><p id="b">b</p></li><li><label class="ProseMirror-widget" contenteditable="false">x</label><p id="c">c</p>' +
      '<ul><li><p id="d">d</p></li></ul></li></ul><span class="ProseMirror-widget" contenteditable="false"></span><p id="e">e</p>';
    const el = (id: string) => root.querySelector(`#${id}`) as Element;
    expect(nextLeafElement(el("a"), root)).toBe(el("b"));
    expect(nextLeafElement(el("b"), root)).toBe(el("c"));
    expect(nextLeafElement(el("c"), root)).toBe(el("d"));
    expect(nextLeafElement(el("d"), root)).toBe(el("e"));
    expect(nextLeafElement(el("e"), root)).toBeNull();
  });

  it("knows a document nested past the depth cap, which the mode refuses", () => {
    const nest = (n: number) => `${"<ul><li>".repeat(n)}<p>deep</p>${"</li></ul>".repeat(n)}`;
    const parse = (html: string) => {
      const el = document.createElement("div");
      el.innerHTML = html;
      return DOMParser.fromSchema(schema).parse(el);
    };
    // A list and its item are two containers: the 32nd stands as one leaf (the cap).
    expect(tooDeep(parse(nest(15)))).toBe(false);
    expect(tooDeep(parse(nest(16)))).toBe(true);
    expect(editEndNote({ kind: "refused", reason: "too-deep" })).toMatch(/nested too deeply/);
  });

  it("keys a leaf whose inner path is unknown by its top-level block (PR 3027 review 8, finding 1)", () => {
    const el = document.createElement("div");
    el.innerHTML = "<p>intro</p><ul><li><p>a</p></li><li><p>b</p></li></ul><p>end</p>";
    const doc = DOMParser.fromSchema(schema).parse(el);
    // No inner paths (the answer's `inner` cut): the items take the list's key.
    expect(leafLayoutKeys(doc, [0, 1, 2], new Map())).toEqual(["0", "1", "1", "2"]);
    // With them, each item its own.
    const inner = new Map([
      ["1", ["listItem", "listItem"]],
      ["1.0", ["paragraph"]],
      ["1.1", ["paragraph"]],
    ]);
    expect(leafLayoutKeys(doc, [0, 1, 2], inner)).toEqual(["0", "1.0.0", "1.1.0", "2"]);
    // A top-level block the layout doesn't hold has no key.
    expect(leafLayoutKeys(doc, [0, 2], new Map())).toEqual(["0", null, null, "1"]);
  });

  it("names the capped container as the leaf holding a place inside it (PR 3027 review 7, finding 4)", () => {
    const html = `${"<ul><li>".repeat(16)}<p>deep</p>${"</li></ul>".repeat(16)}`;
    const el = document.createElement("div");
    el.innerHTML = html;
    const doc = DOMParser.fromSchema(schema).parse(el);
    let pos = -1;
    doc.descendants((n, p) => {
      if (n.isText) pos = p + 1;
    });
    const capped = docLeaves(doc).find((l) => l.capped);
    expect(capped).toBeDefined();
    expect(leafAt(doc.resolve(pos))?.pos).toBe(capped?.pos);
  });
});

describe("leafBetween (PR 3027 review 20, finding 3)", () => {
  const full = getSchema(buildSchemaExtensions());
  const para = (t: string) => full.node("paragraph", null, [full.text(t)]);
  it("finds a block between two paragraphs, and none between neighbours or list items", () => {
    const code = full.node("codeBlock", null, [full.text("x")]);
    const doc = full.node("doc", null, [para("a"), code, para("b"), para("c")]);
    const a = 0;
    const endA = a + doc.child(0).nodeSize;
    const b = endA + code.nodeSize;
    const c = b + doc.child(2).nodeSize;
    expect(leafBetween(doc, endA, b)).toBe(true);
    expect(leafBetween(doc, b + doc.child(2).nodeSize, c)).toBe(false);
    const list = full.node("doc", null, [
      full.node("bulletList", null, [
        full.node("listItem", null, [para("one")]),
        full.node("listItem", null, [para("two")]),
      ]),
    ]);
    // "one" at 2, ends 7; "two" at 9: only item boundaries between.
    expect(leafBetween(list, 7, 9)).toBe(false);
  });
});
